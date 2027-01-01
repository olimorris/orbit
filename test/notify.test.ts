import { expect, test } from "bun:test";
import { createNotifier, notifySequence } from "../src/tui/notify.ts";

const tasks = [{ id: "T3", title: "Do it" }];
const msg = (id: string, title = "T3 Do it - approve the spec") => ({ id, taskId: "T3", title });

test("the escape bytes are OSC 9, OSC 777 and a bell", () => {
  expect(notifySequence("T3 needs you: approve the spec")).toBe(
    "\x1b]9;T3 needs you: approve the spec\x07\x1b]777;notify;Orbit;T3 needs you: approve the spec\x07\x07",
  );
  expect(notifySequence("a\x1b]b;\nc")).not.toContain("\x1b]b");
});

test("a new message notifies once, with the ask from its title", () => {
  const out: string[] = [];
  const n = createNotifier((b) => out.push(b));
  n({ waiting: [], tasks });
  n({ waiting: [msg("m1")], tasks });
  expect(out).toEqual([notifySequence("T3 needs you: approve the spec")]);
  n({ waiting: [msg("m1")], tasks: [...tasks] });
  expect(out).toHaveLength(1);
  n({ waiting: [], tasks });
  n({ waiting: [msg("m2")], tasks });
  expect(out).toHaveLength(2);
});

test("a plan question notifies once per ID", () => {
  const out: string[] = [];
  const n = createNotifier((b) => out.push(b));
  n({ waiting: [], tasks });
  n({ waiting: [], tasks, plan: { id: "p1" } });
  n({ waiting: [], tasks, plan: { id: "p1" } });
  expect(out).toEqual([notifySequence("Orbit needs you: a plan question")]);
  n({ waiting: [], tasks, plan: { id: "p2" } });
  expect(out).toHaveLength(2);
});

test("what is waiting at the first call sends nothing, and finishing sends nothing", () => {
  const out: string[] = [];
  const n = createNotifier((b) => out.push(b));
  n({ waiting: [msg("m1")], tasks, plan: { id: "p1" } });
  n({ waiting: [msg("m1")], tasks, plan: { id: "p1" } });
  n({ waiting: [], tasks: [], plan: undefined });
  expect(out).toEqual([]);
});
