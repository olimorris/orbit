import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore } from "../src/tasks/store.ts";
import { createModel, recordDecision, recordReply } from "../src/tui/model.ts";

test("a thread's events are saved to thread.jsonl and read back into a new model, answers included", async () => {
  const store = new TaskStore(await mkdtemp(join(tmpdir(), "ratchet-thread-")));
  const first = createModel();
  first.onThread((id, e) => void store.thread(id, e));
  first.addThread("T1", { kind: "brief", text: "Do a." });
  first.message({ id: "T1-spec-1", taskId: "T1", stage: "spec", from: "Spec agent", title: "T1 a - approve the spec", summary: "spec" });
  first.openThread("T1");
  recordDecision(first, "T1-spec-1", "reject");
  first.message({ id: "T1-spec-2", taskId: "T1", stage: "spec", from: "Spec agent", title: "T1 a - approve the revised spec", summary: "spec 2" });
  await Bun.sleep(50);
  const saved = await store.threads();
  expect(saved["T1"]!.map((e) => e.kind)).toEqual(["brief", "message", "answer", "message"]);
  const second = createModel();
  second.loadThreads(saved);
  expect(second.state.threads["T1"]).toHaveLength(4);
  // The answered draft is back. The one still waiting comes back from the engine, as it did before threads.
  expect(second.state.messages.map((x) => x.id)).toEqual(["T1-spec-1"]);
  expect(second.state.messages[0]!.answer).toEqual({ kind: "no", text: "rejected" });
});

test("a reply is saved as your words, and the message comes back still waiting", async () => {
  const store = new TaskStore(await mkdtemp(join(tmpdir(), "ratchet-thread-")));
  const first = createModel();
  first.onThread((id, e) => void store.thread(id, e));
  const card = { id: "T1-spec-1", taskId: "T1", stage: "spec" as const, from: "Spec agent", title: "T1 a - approve the spec", summary: "spec" };
  first.message(card);
  expect(recordReply(first, "T1", "shorter please")?.id).toBe("T1-spec-1");
  expect(first.waiting().map((x) => x.id)).toEqual(["T1-spec-1"]);
  await Bun.sleep(50);
  const saved = await store.threads();
  expect(saved["T1"]!.map((e) => e.kind)).toEqual(["message", "say"]);
  const second = createModel();
  second.loadThreads(saved);
  // Nothing marks it answered, so it isn't loaded as answered. The engine posts its card again, and it waits.
  expect(second.state.messages).toEqual([]);
  second.message(card);
  expect(second.waiting().map((x) => x.id)).toEqual(["T1-spec-1"]);
  expect(recordDecision(second, "T1-spec-1", "approve")?.id).toBe("T1-spec-1");
  expect(second.waiting()).toEqual([]);
});
