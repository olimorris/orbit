import { expect, test } from "bun:test";
import { programStatus, statusReporter } from "../src/tui/status.ts";

test("idle when nothing is going on", () => {
  expect(programStatus({ busy: false, working: 0, waiting: 0 })).toEqual({ state: "idle", app: "ratchet" });
});

test("working counts tasks, or says thinking for the orchestrator alone", () => {
  expect(programStatus({ busy: false, working: 3, waiting: 0 })).toMatchObject({ state: "working", message: "3 tasks working" });
  expect(programStatus({ busy: true, working: 1, waiting: 0 })).toMatchObject({ message: "1 task working" });
  expect(programStatus({ busy: true, working: 0, waiting: 0 })).toMatchObject({ state: "working", message: "thinking" });
});

test("needing you wins over working", () => {
  expect(programStatus({ busy: true, working: 3, waiting: 2 })).toEqual({ state: "blocked", kind: "question", app: "ratchet", message: "2 tasks need you" });
  expect(programStatus({ busy: false, working: 0, waiting: 1 })).toMatchObject({ message: "1 task needs you" });
});

test("only sends when the report changes", () => {
  const sent: string[] = [];
  const report = statusReporter((s) => sent.push(s.state));
  report({ state: "idle", app: "ratchet" });
  report({ state: "idle", app: "ratchet" });
  report({ state: "working", app: "ratchet", message: "thinking" });
  report({ state: "idle", app: "ratchet" });
  expect(sent).toEqual(["idle", "working", "idle"]);
});
